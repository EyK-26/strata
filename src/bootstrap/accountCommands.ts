import { revokeUserSessions } from '#core/auth/oneTimeToken';
import { hashPassword } from '#core/auth/password';
import type { PersistenceInvocation } from '#core/contracts/persistence';
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import type { TransactionSession } from '#core/database/session';
import { isProductionEnv } from '#core/runtime/appEnv';
import { buildOtpauthUrl, generateTotpSecret } from '#core/security/totp';

import type { AccountDirectoryDefinition } from './auth/accountDirectory';
import { forgetPasskeys } from './auth/passkeys';
import { insertWorkspace } from './workspaceCommands';

type Environment = Readonly<Record<string, string | undefined>>;

/** What a command boot of the application gives the account commands. */
interface AccountCommandApp {
	readonly invoke: PersistenceInvocation;
	/** The separately validated operations authority; an application with workspaces has one. */
	readonly operations?: PersistenceInvocation;
	readonly context: { dispose(): Promise<void> };
}

interface AccountCommandOptions {
	readonly accounts: AccountDirectoryDefinition;
	/** The environment the boot resolves, with the application's defaults. */
	readonly environment: Environment;
	/** Boots the application in command mode. */
	readonly boot: () => Promise<AccountCommandApp>;
}

interface InitialAdminInput {
	readonly email: string;
	readonly name: string;
	readonly password: string;
	readonly workspaceId?: number;
	readonly localMfa?: boolean;
}

const initialAdminRefusals = Object.freeze({
	alreadyProvisioned: 'The one-time initial admin has already been provisioned.',
	existingAdmin: 'An admin already exists.',
	existingAccount: 'The account already exists; provisioning never promotes accounts.',
	missingWorkspace:
		'The workspace does not exist. Create it with bun strata workspace:create first.',
	localOnly: 'Pre-enrolled MFA is available only in a local or test environment.',
	disabledMfa: 'Pre-enrollment requires active application MFA.',
});

const initialAdminMessages = new WeakMap<object, string>();

class InitialAdminRefusal extends Error {
	constructor(reason: keyof typeof initialAdminRefusals) {
		const message = initialAdminRefusals[reason];

		super(message);
		this.name = 'InitialAdminRefusal';
		initialAdminMessages.set(this, message);
	}
}

/** Return the static diagnostic only for a refusal issued by the framework. */
export function initialAdminRefusalMessage(error: unknown): string | undefined {
	return typeof error === 'object' && error !== null ? initialAdminMessages.get(error) : undefined;
}

/** With workspaces, the operations role writes the rows of every one; the runtime role cannot. */
function commandInvocation(app: AccountCommandApp, workspaces: boolean, purpose: string) {
	if (!workspaces) {
		return app.invoke;
	}

	if (!app.operations) {
		throw new Error(
			`With workspaces, ${purpose} requires OPERATIONS_DATABASE_URL with a separately validated operations role.`,
		);
	}

	return app.operations;
}

/**
 * Create the first administrator: one transaction that records the one-time claim, refuses
 * when an admin or the account already exists and, with workspaces, when the workspace does not.
 * The application completes assurance, except when an operator explicitly selects local MFA.
 */
async function provisionInitialAdmin(
	{ accounts, environment, boot }: AccountCommandOptions,
	input: InitialAdminInput,
): Promise<{ readonly otpauth: string } | undefined> {
	if (input.localMfa && isProductionEnv(environment)) {
		throw new InitialAdminRefusal('localOnly');
	}

	if (input.localMfa && !accounts.schema.mfa) {
		throw new InitialAdminRefusal('disabledMfa');
	}

	const secret = input.localMfa ? generateTotpSecret() : undefined;

	const localMfa = secret ? createMfaSecretCodec(environment).protectMfaSecret(secret) : undefined;

	// Hash before acquiring the database claim; only the official auth helper owns crypto.
	const passwordHash = await hashPassword(input.password);

	const emails = accounts.bindEmails(environment);

	const lookup = emails.emailIdentifier(input.email);

	const { workspaceId } = input;

	const values: [string, unknown][] = [
		['name', input.name],
		...Object.entries(emails.emailColumns(input.email)),
		['password', passwordHash],
		['is_admin', true],
	];

	if (localMfa) {
		values.push(['mfa_enabled', true], ['mfa_secret', localMfa], ['email_verified_at', new Date()]);
	}

	const app = await boot();

	try {
		const invoke = commandInvocation(app, accounts.workspaces, 'initial-admin provisioning');

		const provision = async (db: TransactionSession) => {
			// The singleton primary key serializes bootstrap commands across all workspaces/processes.
			const [claim] = await db.execute<{ id: number }>({
				text: 'INSERT INTO initial_admin_provisioning (id, email) VALUES (1, $1) ON CONFLICT (id) DO NOTHING RETURNING id',
				// The claim records which address took it, as it is looked up.
				params: [lookup],
			});

			if (!claim) {
				throw new InitialAdminRefusal('alreadyProvisioned');
			}

			if (
				(
					await db.execute({
						text: 'SELECT id FROM users WHERE is_admin = TRUE LIMIT 1',
						params: [],
					})
				).length
			) {
				throw new InitialAdminRefusal('existingAdmin');
			}

			if (
				(
					await db.execute({
						text: 'SELECT id FROM users WHERE email_lookup = $1',
						params: [lookup],
					})
				).length
			) {
				throw new InitialAdminRefusal('existingAccount');
			}

			if (
				accounts.workspaces &&
				!(
					await db.execute({
						text: 'SELECT id FROM workspaces WHERE id = $1',
						params: [workspaceId],
					})
				).length
			) {
				throw new InitialAdminRefusal('missingWorkspace');
			}

			const stored = Object.entries(emails.storedColumns(Object.fromEntries(values)));

			const [created] = await db.execute<{ id: number }>({
				text: `INSERT INTO users (${stored.map(([column]) => column).join(', ')}) VALUES (${stored.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING id`,
				params: stored.map(([, value]) => value),
			});

			if (accounts.workspaces) {
				const owned = await db.execute({
					text: "INSERT INTO workspace_memberships (workspace_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active') RETURNING user_id",
					params: [workspaceId, created?.id],
				});

				if (owned.length !== 1) {
					throw new Error('Initial workspace membership is missing.');
				}
			}
		};

		await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'cli.initial-admin' } },
			async ({ database }) => {
				await database.transaction(provision);
			},
		);

		return secret
			? Object.freeze({
					otpauth: buildOtpauthUrl({ issuer: 'Strata Local', account: input.email, secret }),
				})
			: undefined;
	} finally {
		await app.context.dispose();
	}
}

/** Create a workspace explicitly through the already validated operations role. */
async function createWorkspace(
	{ accounts, environment, boot }: AccountCommandOptions,
	slug: string,
	owner?: string,
) {
	const lookup =
		owner === undefined ? undefined : accounts.bindEmails(environment).emailIdentifier(owner);

	const app = await boot();

	try {
		const invoke = commandInvocation(app, accounts.workspaces, 'workspace creation');

		return await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'cli.workspace-create' } },
			({ database }) =>
				database.transaction(async (db) => {
					const workspace = await insertWorkspace(db, slug);

					if (lookup !== undefined) {
						const [membership] = await db.execute({
							text: `INSERT INTO workspace_memberships (workspace_id, user_id, role, status)
								SELECT $1, id, 'owner', 'active' FROM users
								WHERE email_lookup = $2 AND is_active
								RETURNING user_id`,
							params: [workspace.id, lookup],
						});

						// The workspace goes with the refusal.
						if (!membership) {
							throw new Error(`No active account has the email ${owner}.`);
						}
					}

					return workspace;
				}),
		);
	} finally {
		await app.context.dispose();
	}
}

/** The operator has confirmed the account holder through the application's recovery procedure. */
async function resetAccountMfa(
	{ accounts, environment, boot }: AccountCommandOptions,
	email: string,
): Promise<void> {
	if (!accounts.schema.mfa) {
		throw new Error('This application has no MFA enrollment to reset.');
	}

	const lookup = accounts.bindEmails(environment);

	const app = await boot();

	try {
		const invoke = commandInvocation(app, accounts.workspaces, 'MFA recovery');

		await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'cli.mfa-recovery' } },
			({ database }) =>
				database.transaction(async (selected) => {
					const [user] = await selected.execute<{ id: number }>({
						text: 'SELECT id FROM users WHERE email_lookup = $1 AND is_active FOR UPDATE',
						params: [lookup.emailIdentifier(email)],
					});

					if (!user) {
						throw new Error('Active account not found.');
					}

					await selected.execute({
						text: `UPDATE users SET mfa_enabled = FALSE, mfa_secret = NULL,
							mfa_last_totp_step = NULL, mfa_recovery_codes = NULL WHERE id = $1`,
						params: [user.id],
					});

					if (accounts.schema.passkeys) {
						await forgetPasskeys(selected, user.id);
					}

					await revokeUserSessions(selected, user.id);
				}),
		);
	} finally {
		await app.context.dispose();
	}
}

export type { AccountCommandApp, InitialAdminInput };
export { commandInvocation, createWorkspace, provisionInitialAdmin, resetAccountMfa };
