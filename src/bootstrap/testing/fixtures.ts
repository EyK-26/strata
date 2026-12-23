import { hashPassword } from '@getstrata/core/auth/password';
import type { PersistenceInvocation } from '@getstrata/core/contracts/persistence';
import { createFieldEncryptionCodec } from '@getstrata/core/crypto/fieldEncryption';
import { createMfaSecretCodec } from '@getstrata/core/crypto/mfaSecret';
import type { TransactionSession } from '@getstrata/core/database/session';
import type { SqlOutbox } from '@getstrata/core/events/outbox';
import { generateTotp, generateTotpSecret } from '@getstrata/core/security/totp';
import type { TenantContext } from '@getstrata/core/tenant/tenantContext';
import { runWithTenantDatabase } from '@getstrata/core/tenant/tenantDatabaseScope';

import type { AccountDirectoryDefinition } from '../auth/accountDirectory';
import type { DatabaseTenantResolver } from '../tenantResolution';
import { insertWorkspace } from '../workspaceCommands';

type Environment = Readonly<Record<string, string | undefined>>;

type FixtureRole = 'member' | 'admin' | 'owner';

interface TestAccountOptions {
	readonly name?: string;
	readonly email?: string;
	readonly password?: string;
	readonly workspaceId?: number;
	readonly role?: FixtureRole;
	readonly verified?: boolean;
	readonly mfa?: boolean;
}

interface TestAccount {
	readonly id: number;
	readonly email: string;
	readonly password: string;
	/** Returns a current TOTP code. The application's replay protection still applies. */
	code(): string | undefined;
}

interface FixtureOptions {
	readonly environment: Environment;
	readonly invoke: PersistenceInvocation;
	readonly operations?: PersistenceInvocation;
	readonly resolveTenant: DatabaseTenantResolver;
	readonly accounts?: AccountDirectoryDefinition;
	readonly outbox: Pick<SqlOutbox, 'processNext'>;
}

const execution = { kind: 'command', actor: { kind: 'system', policy: 'test.fixtures' } } as const;

/** Constructed only by an explicitly enabled test boot whose database selection was validated. */
export function createTestFixtures(options: FixtureOptions) {
	const { invoke, operations, resolveTenant, accounts, environment, outbox } = options;

	function workspaceInvocation(): PersistenceInvocation {
		if (!operations) {
			throw new Error('Workspace fixtures require a separate test operations database connection.');
		}

		return operations;
	}

	async function findWorkspace(id: number): Promise<TenantContext> {
		if (!Number.isSafeInteger(id) || id <= 0) {
			throw new TypeError('Expected a positive workspace ID.');
		}

		const tenant = await workspaceInvocation()(execution, ({ database }) =>
			database.transaction((db) => resolveTenant(db, id)),
		);

		if (!tenant || tenant.id !== id) {
			throw new Error(`Test workspace ${id} is unavailable.`);
		}

		return Object.freeze({ ...tenant });
	}

	return Object.freeze({
		workspaces: Object.freeze({
			async create(slug = `test-${crypto.randomUUID()}`): Promise<TenantContext> {
				return workspaceInvocation()(execution, ({ database }) =>
					database.transaction((db) => insertWorkspace(db, slug)),
				);
			},
			/** Read or seed as the runtime role in a real, committed tenant transaction. */
			async run<T>(
				id: number,
				work: (db: TransactionSession, workspace: TenantContext) => T | Promise<T>,
			): Promise<T> {
				const tenant = await findWorkspace(id);

				return invoke({ ...execution, tenant: { id } }, ({ database, policy }) =>
					runWithTenantDatabase(database, policy, tenant, (db) => work(db, tenant)),
				);
			},
		}),
		users: Object.freeze({
			/** Store a real password and optional MFA secret. Sign in through your app's HTTP routes. */
			async create(input: TestAccountOptions = {}): Promise<TestAccount> {
				if (!accounts) {
					throw new Error('Account fixtures require defineApp.auth.accounts.');
				}

				const role = input.role ?? 'member';

				const privileged = role === 'admin' || role === 'owner';

				const verified = input.verified ?? privileged;

				const mfa = input.mfa ?? privileged;

				if ((role !== 'member' && !privileged) || (role === 'owner' && !accounts.rls)) {
					throw new TypeError('Invalid account fixture role.');
				}

				if (privileged && (!verified || !mfa)) {
					throw new TypeError('Privileged fixtures require email verification and MFA.');
				}

				if (mfa && (!accounts.schema.mfa || environment.FEATURE_MFA === 'false')) {
					throw new Error('MFA fixtures require enabled application MFA.');
				}

				if (input.workspaceId !== undefined && !accounts.rls) {
					throw new TypeError('workspaceId is available only in an RLS application.');
				}

				const tenantId = accounts.rls ? (await findWorkspace(input.workspaceId ?? 1)).id : 1;

				const email = input.email ?? `${crypto.randomUUID()}@example.test`;

				const password = input.password ?? `Test-${crypto.randomUUID()}`;

				const hashed = await hashPassword(password);

				const secret = mfa ? generateTotpSecret() : undefined;

				const columns = accounts
					.bindEmails(createFieldEncryptionCodec(environment))
					.emailColumns(email);

				const target = accounts.rls ? workspaceInvocation() : invoke;

				const id = await target(execution, ({ database }) =>
					database.transaction(async (db) => {
						const values = {
							name: input.name ?? 'Test User',
							...columns,
							password: hashed,
							is_admin: privileged,
							email_verified_at: verified ? db.dialect.timestampValue(new Date()) : null,
							...(accounts.schema.tenantColumn ? { tenant_id: tenantId } : {}),
							...(secret
								? {
										mfa_enabled: true,
										mfa_secret: createMfaSecretCodec(environment).protectMfaSecret(secret),
									}
								: {}),
						};

						const [row] = await db.execute<{ id: number }>({
							text: `INSERT INTO users (${Object.keys(values).join(', ')}) VALUES (${Object.keys(
								values,
							)
								.map((_, index) => `$${index + 1}`)
								.join(', ')}) RETURNING id`,
							params: Object.values(values),
						});

						if (!row) {
							throw new Error('Test account creation returned no row.');
						}

						if (accounts.rls) {
							const [membership] = await db.execute<{ user_id: number }>({
								text: "INSERT INTO workspace_memberships (role, tenant_id, user_id, status) VALUES ($1, $2, $3, 'active') RETURNING user_id",
								params: [role, tenantId, row.id],
							});

							if (!membership) {
								throw new Error('Test account workspace membership is missing.');
							}
						}

						return row.id;
					}),
				);

				return Object.freeze({ id, email, password, code: () => secret && generateTotp(secret) });
			},
			/** Delete an account and the rows that cascade from it. */
			async delete(id: number): Promise<void> {
				if (!accounts) {
					throw new Error('Account fixtures require defineApp.auth.accounts.');
				}

				const target = accounts.rls ? workspaceInvocation() : invoke;

				await target(execution, ({ database }) =>
					database.transaction((db) =>
						db.execute({ text: 'DELETE FROM users WHERE id = $1', params: [id] }),
					),
				);
			},
		}),
		outbox: Object.freeze({
			/** Process currently due deliveries, including their committed listener work. */
			async drain({
				maxDeliveries = 100,
				signal,
			}: { maxDeliveries?: number; signal?: AbortSignal } = {}) {
				if (!Number.isSafeInteger(maxDeliveries) || maxDeliveries < 1 || maxDeliveries > 10_000) {
					throw new RangeError('maxDeliveries must be an integer between 1 and 10000.');
				}

				let processed = 0;

				while (processed < maxDeliveries && (await outbox.processNext({ signal }))) {
					processed++;
				}

				return Object.freeze({ processed, reachedLimit: processed === maxDeliveries });
			},
		}),
	});
}

export type TestFixtures = ReturnType<typeof createTestFixtures>;

export type { TestAccount, TestAccountOptions };
