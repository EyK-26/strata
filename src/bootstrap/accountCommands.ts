import { revokeUserSessions } from '@getstrata/core/auth/oneTimeToken';
import { hashPassword } from '@getstrata/core/auth/password';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import {
	createFieldEncryptionCodec,
	resolveFieldEncryptionKeyring,
} from '@getstrata/core/crypto/fieldEncryption';
import {
	type FieldEncryptionRotationOptions,
	fieldEncryptionRotationRepository,
	runFieldEncryptionRotationBatch,
} from '@getstrata/core/crypto/fieldEncryptionRotation';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import { BaseRepository } from '@getstrata/core/database/baseRepository';
import type { DatabaseDefinition } from '@getstrata/core/database/bindings';
import { defineRepository } from '@getstrata/core/database/definitions';
import type { TransactionSession } from '@getstrata/core/database/session';
import { defineTable } from '@getstrata/core/database/table';
import { isProductionEnv } from '@getstrata/core/runtime/appEnv';
import { buildOtpauthUrl, generateTotpSecret } from '@getstrata/core/security/totp';

import type { AccountDirectoryDefinition } from './auth/accountDirectory';
import { forgetPasskeys } from './auth/passkeys';
import { insertWorkspace } from './workspaceCommands';

type Environment = Readonly<Record<string, string | undefined>>;

/** What a command boot of the application gives the account commands. */
interface AccountCommandApp {
	readonly invoke: PersistenceInvocation;
	/** The separately validated operations authority; RLS applications have one. */
	readonly operations?: PersistenceInvocation;
	readonly context: { dispose(): Promise<void> };
}

interface AccountCommandOptions {
	readonly accounts: AccountDirectoryDefinition;
	/** The environment the boot resolves, with the application's defaults. */
	readonly environment: Environment;
	/** Boots the application in command mode, with extra repositories for the command. */
	readonly boot: (
		repositories: NonNullable<DatabaseDefinition['repositories']>,
	) => Promise<AccountCommandApp>;
}

interface InitialAdminInput {
	readonly email: string;
	readonly name: string;
	readonly password: string;
	readonly tenantId?: number;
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

/** RLS writes every tenant's rows through the operations role; the runtime role cannot. */
function commandInvocation(app: AccountCommandApp, rls: boolean, purpose: string) {
	if (!rls) {
		return app.invoke;
	}

	if (!app.operations) {
		throw new Error(
			`RLS ${purpose} requires OPERATIONS_DATABASE_URL with a separately validated operations role.`,
		);
	}

	return app.operations;
}

/**
 * Create the first administrator: one transaction that records the one-time claim, refuses
 * when an admin or the account already exists and, with tenancy, when the tenant does not.
 * The application completes assurance, except when an operator explicitly selects local MFA.
 */
async function provisionInitialAdmin(
	{ accounts, environment, boot }: AccountCommandOptions,
	input: InitialAdminInput,
): Promise<{ readonly otpauth: string } | undefined> {
	if (input.localMfa && isProductionEnv(environment)) {
		throw new InitialAdminRefusal('localOnly');
	}

	if (input.localMfa && (!accounts.schema.mfa || environment.FEATURE_MFA === 'false')) {
		throw new InitialAdminRefusal('disabledMfa');
	}

	const secret = input.localMfa ? generateTotpSecret() : undefined;

	const localMfa = secret ? createMfaSecretCodec(environment).protectMfaSecret(secret) : undefined;

	// Hash before acquiring the database claim; only the official auth helper owns crypto.
	const passwordHash = await hashPassword(input.password);

	// The stored email follows FEATURE_FIELD_ENCRYPTION like every other account write.
	const columns = accounts
		.bindEmails(createFieldEncryptionCodec(environment))
		.emailColumns(input.email);

	const lookup: readonly [string, string] = columns.email_lookup
		? ['email_lookup', columns.email_lookup]
		: ['email', columns.email];

	// With tenancy the operator names the tenant; a tenant column without it is the home tenant.
	const tenantId = accounts.rls ? input.tenantId : accounts.schema.tenantColumn ? 1 : undefined;

	const values: [string, unknown][] = [
		['name', input.name],
		...Object.entries(columns),
		['password', passwordHash],
		['is_admin', true],
	];

	if (tenantId !== undefined) {
		values.push(['tenant_id', tenantId]);
	}

	if (localMfa) {
		values.push(['mfa_enabled', true], ['mfa_secret', localMfa], ['email_verified_at', new Date()]);
	}

	const app = await boot([]);

	try {
		const invoke = commandInvocation(app, accounts.rls, 'initial-admin provisioning');

		const provision = async (db: TransactionSession) => {
			// The singleton primary key serializes bootstrap commands across all tenants/processes.
			const [claim] = await db.execute<{ id: number }>({
				text: 'INSERT INTO initial_admin_provisioning (id, email) VALUES (1, $1) ON CONFLICT (id) DO NOTHING RETURNING id',
				params: [columns.email],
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
						text: `SELECT id FROM users WHERE ${lookup[0]} = $1`,
						params: [lookup[1]],
					})
				).length
			) {
				throw new InitialAdminRefusal('existingAccount');
			}

			if (
				accounts.rls &&
				!(await db.execute({ text: 'SELECT id FROM tenant WHERE id = $1', params: [tenantId] }))
					.length
			) {
				throw new InitialAdminRefusal('missingWorkspace');
			}

			const [created] = await db.execute<{ id: number }>({
				text: `INSERT INTO users (${values.map(([column]) => column).join(', ')}) VALUES (${values.map((_, index) => `$${index + 1}`).join(', ')}) RETURNING id`,
				params: values.map(([, value]) => value),
			});

			if (accounts.rls) {
				const owned = await db.execute({
					text: "INSERT INTO workspace_memberships (tenant_id, user_id, role, status) VALUES ($1, $2, 'owner', 'active') RETURNING user_id",
					params: [tenantId, created?.id],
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
async function createWorkspace({ accounts, boot }: AccountCommandOptions, slug: string) {
	const app = await boot([]);

	try {
		const invoke = commandInvocation(app, accounts.rls, 'workspace creation');

		return await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'cli.workspace-create' } },
			({ database }) => database.transaction((db) => insertWorkspace(db, slug)),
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

	const lookup = accounts.bindEmails(createFieldEncryptionCodec(environment));

	const app = await boot([]);

	try {
		const invoke = commandInvocation(app, accounts.rls, 'MFA recovery');

		await invoke(
			{ kind: 'command', actor: { kind: 'system', policy: 'cli.mfa-recovery' } },
			({ database }) =>
				database.transaction(async (selected) => {
					const [user] = await selected.execute<{ id: number }>({
						text: `SELECT id FROM users WHERE ${accounts.emailLookup ? 'email_lookup' : 'email'} = $1 AND is_active FOR UPDATE`,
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

type EncryptedUserColumns = {
	id: number;
	email: string;
	email_lookup: string;
	mfa_secret: string | null;
};

/** Only the encrypted account columns and their lookup; rotation reads and writes nothing else. */
const encryptedUsers = defineRepository({
	name: 'bootstrap.encryptedAccounts',
	table: defineTable<EncryptedUserColumns, 'id'>({
		name: 'users',
		primaryKey: 'id',
		columns: ['id', 'email', 'email_lookup', 'mfa_secret'],
	}),
	dependencies: [] as const,
	create: (binding) => new BaseRepository(binding),
});

type RotatedFields = FieldEncryptionRotationOptions<EncryptedUserColumns, 'id'>['fields'];

/**
 * Re-encrypt the account fields under the active key, then audit that every row reads under it.
 * Run it with every HTTP process, worker and command stopped, after deploying the keyring to all
 * of them. A rerun after a failure starts a new pass that skips current accounts. Returns the
 * number of rewritten accounts, or undefined when there is nothing to rotate.
 */
async function rotateAccountEncryption({
	accounts,
	environment,
	boot,
}: AccountCommandOptions): Promise<number | undefined> {
	const configured = resolveFieldEncryptionKeyring(environment);

	if (!configured) {
		throw new Error('encryption:rotate needs KMS_ENCRYPTION_KEYRING.');
	}

	const emailsEncrypted =
		accounts.emailLookup && createFieldEncryptionCodec(environment).isFieldEncryptionEnabled();

	const fields: RotatedFields = [
		...(emailsEncrypted
			? ([
					{
						column: 'email',
						purpose: 'email',
						lookupColumn: 'email_lookup',
						plaintext: 'encrypt',
					},
				] as const)
			: []),
		...(accounts.schema.mfa ? ([{ column: 'mfa_secret', purpose: 'mfa' }] as const) : []),
	];

	if (fields.length === 0) {
		return undefined;
	}

	const keyring = configured.keyring;

	// Distinct per invocation; a rerun starts a fresh pass that skips rows already current.
	const run = Date.now().toString(36);

	const app = await boot([fieldEncryptionRotationRepository, encryptedUsers]);

	try {
		const invoke = commandInvocation(app, accounts.rls, 'encryption rotation');

		let changed = 0;

		for (const mode of ['rotate', 'audit'] as const) {
			for (let completed = false; !completed;) {
				const batch = await invoke(
					{ kind: 'command', actor: { kind: 'system', policy: 'cli.encryption-rotation' } },
					async ({ database }) => {
						try {
							return await runFieldEncryptionRotationBatch({
								session: database,
								tenantId: null,
								repository: encryptedUsers,
								runId: `users-${mode}-${run}`,
								scopeId: 'users',
								maintenanceMode: true,
								source: keyring,
								target: keyring,
								fields,
								mode,
								batchSize: 100,
							});
						} catch (error) {
							throw new Error(
								'Account encryption rotation batch failed. After resolving the failure, rerun bun strata encryption:rotate to start a fresh pass that skips current rows.',
								{ cause: error },
							);
						}
					},
				);

				changed += batch.changed;
				completed = batch.completed;
			}
		}

		return changed;
	} finally {
		await app.context.dispose();
	}
}

export type { AccountCommandApp, AccountCommandOptions, InitialAdminInput };
export { createWorkspace, provisionInitialAdmin, resetAccountMfa, rotateAccountEncryption };
