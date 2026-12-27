import { hashPassword } from '#core/auth/password';
/**
 * Accounts, workspaces and credentials of the application under test. They are written and
 * issued by the code that signing in uses, so a request cannot tell them from real ones.
 */
import { createMfaSecretCodec } from '#core/crypto/mfaSecret';
import { DB } from '#core/database/model';
import type { TransactionSession } from '#core/database/session';
import { generateTotp, generateTotpSecret } from '#core/security/totp';
import type { TenantContext } from '#core/tenant/tenantContext';
import { runWithTenantDatabase } from '#core/tenant/tenantDatabaseScope';

import { insertAccount } from '../auth/accountCreation';
import { insertWorkspace } from '../workspaceCommands';

import type { Credential } from './client';
import type { TestTools } from './tools';

export interface TestUserOptions {
	readonly name?: string;
	readonly email?: string;
	readonly password?: string;
	/**
	 * The role in the workspace, or `null` for an account that is no member of it. Without
	 * tenancy, `admin` is the application's administrator.
	 */
	readonly role?: 'member' | 'admin' | 'owner' | null;
	readonly workspace?: number | TenantContext;
	/** Whether the email address is verified; it is unless this is false. */
	readonly verified?: boolean;
	/** Enrol a TOTP secret; administrators have one. */
	readonly mfa?: boolean;
	/** Columns the application added to its User model. */
	readonly attributes?: Readonly<Record<string, unknown>>;
}

export interface TestUser {
	readonly id: number;
	readonly email: string;
	readonly password: string;
	/** The user's workspace, in an application with tenancy. */
	readonly workspaceId?: number;
	/** A current TOTP code, for a user with MFA. */
	code(): string | undefined;
}

export interface ActingAsOptions {
	/** Send an API token with these abilities instead of a session cookie. */
	readonly abilities?: readonly string[];
}

export interface RunOptions {
	/** Workspace 1 by default. */
	readonly workspace?: number | TenantContext;
}

/** The columns the framework writes; `attributes` are the application's own. */
const FRAMEWORK_COLUMNS = [
	'id',
	'name',
	'email',
	'email_lookup',
	'password',
	'is_admin',
	'is_active',
	'auth_version',
	'email_verified_at',
	'session_valid_after',
	'mfa_secret',
	'mfa_enabled',
	'mfa_recovery_codes',
	'mfa_last_totp_step',
	'tenant_id',
	'created_at',
	'updated_at',
];

const DEFAULT_PASSWORD = `Test-${crypto.randomUUID()}`;

let defaultHash: Promise<string> | undefined;

const execution = { kind: 'command', actor: { kind: 'system', policy: 'test.fixtures' } } as const;

export function createTestAccounts(tools: TestTools) {
	const { invoke, operations, resolveTenant, accounts, environment, auth } = tools;

	const tenancy = operations !== undefined;

	const workspaceId = (value: number | TenantContext | undefined): number => {
		if (value !== undefined && !tenancy) {
			throw new TypeError('This application has no tenancy, so it has no workspaces.');
		}

		return typeof value === 'object' ? value.id : (value ?? 1);
	};

	function operating() {
		if (!operations) {
			throw new TypeError('This application has no tenancy, so it has no workspaces.');
		}

		return operations;
	}

	async function findWorkspace(id: number): Promise<TenantContext> {
		const tenant = await operating()(execution, ({ database }) =>
			database.transaction((db) => resolveTenant(db, id)),
		);

		if (!tenant) {
			throw new Error(`Workspace ${id} does not exist: create one with app.workspace().`);
		}

		return Object.freeze({ ...tenant });
	}

	/** Committed work of the runtime role, with models bound to it. */
	async function run<T>(
		work: (db: TransactionSession) => T | Promise<T>,
		options: RunOptions = {},
	): Promise<T> {
		if (!tenancy) {
			workspaceId(options.workspace);

			return invoke(execution, ({ database }) =>
				database.transaction((db) => DB.run(db, () => work(db))),
			);
		}

		const tenant = await findWorkspace(workspaceId(options.workspace));

		return invoke({ ...execution, tenant: { id: tenant.id } }, ({ database, policy }) =>
			runWithTenantDatabase(database, policy, tenant, (db) => DB.run(db, () => work(db))),
		);
	}

	function directory() {
		if (!accounts) {
			throw new TypeError('This application has no auth, so it has no users.');
		}

		return accounts;
	}

	async function user(input: TestUserOptions = {}): Promise<TestUser> {
		const definition = directory();

		const role = input.role === undefined ? 'member' : input.role;

		const privileged = role === 'admin' || role === 'owner';

		const verified = input.verified ?? true;

		const mfa = input.mfa ?? privileged;

		if (role === 'owner' && !tenancy) {
			throw new TypeError('Only an application with tenancy has workspace owners.');
		}

		if (role === null && !tenancy) {
			throw new TypeError('This application has no tenancy, so its accounts have no membership.');
		}

		if (privileged && (!verified || !mfa || !definition.schema.mfa)) {
			throw new TypeError(
				'An administrator needs a verified address and MFA, and an application with MFA.',
			);
		}

		if (mfa && !definition.schema.mfa) {
			throw new TypeError('This application has no MFA.');
		}

		const reserved = Object.keys(input.attributes ?? {}).filter((key) =>
			FRAMEWORK_COLUMNS.includes(key),
		);

		if (reserved.length) {
			throw new TypeError(
				`app.user() takes your own columns in "attributes", not ${reserved.join(', ')}.`,
			);
		}

		const tenant = tenancy ? await findWorkspace(workspaceId(input.workspace)) : undefined;

		if (!tenancy) {
			workspaceId(input.workspace);
		}

		const email = input.email ?? `${crypto.randomUUID()}@example.test`;

		const password = input.password ?? DEFAULT_PASSWORD;

		// Hashing is slow by design: the default password is hashed once.
		let passwordHash: string | undefined;

		if (input.password === undefined) {
			defaultHash ??= hashPassword(DEFAULT_PASSWORD);
			passwordHash = await defaultHash;
		}

		const secret = mfa ? generateTotpSecret() : undefined;

		const target = operations ?? invoke;

		const id = await target(execution, ({ database }) =>
			database.transaction((db) =>
				insertAccount(
					db,
					{ accounts: definition, environment },
					{
						name: input.name,
						email,
						password,
						passwordHash,
						verified,
						attributes: {
							...input.attributes,
							// With tenancy, a role is the membership's: never the platform administrator.
							is_admin: privileged && !tenancy,
							...(secret
								? {
										mfa_enabled: true,
										mfa_secret: createMfaSecretCodec(environment).protectMfaSecret(secret),
									}
								: {}),
						},
					},
					{ tenantId: tenant?.id ?? 1, role },
				),
			),
		);

		return Object.freeze({
			id,
			email,
			password,
			...(tenant ? { workspaceId: tenant.id } : {}),
			code: () => secret && generateTotp(secret),
		});
	}

	/** A session cookie or API token, issued as a login of this account would issue it. */
	async function credential(
		account: { readonly id: number; readonly workspaceId?: number },
		options: ActingAsOptions,
		origin: string,
	): Promise<Credential> {
		const { accounts: store, workflows, session } = auth;

		if (!accounts || !store || !workflows) {
			throw new TypeError('This application has no auth, so nobody can sign in.');
		}

		const tenant = tenancy
			? await findWorkspace(workspaceId(account.workspaceId))
			: { id: 1, slug: 'default' };

		const target = tenancy
			? <T>(work: Parameters<typeof invoke<T>>[1]) =>
					invoke({ ...execution, tenant: { id: tenant.id } }, work)
			: <T>(work: Parameters<typeof invoke<T>>[1]) => invoke(execution, work);

		return target(async ({ database, policy }) => {
			// What a login request has established before anyone is signed in.
			const ports = {
				database,
				policy,
				established: {
					tenant,
					auth: { user: null, credentialSource: null },
					memberships: [],
				},
			};

			return store.runWithLockedAuthUser(ports, account.id, async (record, child) => {
				if (!record) {
					throw new Error(`There is no user ${account.id} to act as.`);
				}

				if (!record.is_active) {
					throw new Error(`User ${account.id} is suspended and cannot sign in.`);
				}

				const bound = { ...ports, database: child.database };

				if (options.abilities === undefined && session) {
					const { setCookie } = await session(bound).signIn(
						{
							id: record.id,
							name: record.name ?? record.email ?? '',
							email: record.email ?? '',
							is_admin: record.role === 'admin',
							is_active: record.is_active,
							auth_version: record.auth_version,
						},
						{ request: new Request(origin) },
					);

					return { cookie: setCookie };
				}

				const grants = (await workflows.tokenGrants(bound, record)) ?? [];

				const abilities = [...(options.abilities ?? grants)];

				const missing = abilities.filter((ability) => !grants.includes(ability));

				if (missing.length) {
					throw new TypeError(`User ${account.id} cannot be granted ${missing.join(', ')}.`);
				}

				const { token } = await workflows.createApiToken(bound, record, {
					name: 'test',
					abilities,
				});

				return { bearer: token };
			});
		});
	}

	return {
		user,
		run,
		credential,
		findWorkspace,
		async workspace(slug = `test-${crypto.randomUUID()}`): Promise<TenantContext> {
			return operating()(execution, ({ database }) =>
				database.transaction((db) => insertWorkspace(db, slug)),
			);
		},
	};
}
