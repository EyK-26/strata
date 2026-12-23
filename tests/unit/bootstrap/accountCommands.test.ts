import { describe, expect, test } from 'bun:test';
import assert from 'node:assert/strict';

import { runInitialAdminCommand } from '@getstrata/cli/initialAdmin';

import {
	type AccountCommandApp,
	createWorkspace,
	provisionInitialAdmin,
	resetAccountMfa,
	rotateAccountEncryption,
} from '../../../src/bootstrap/accountCommands.ts';
import { defineAccountDirectory } from '../../../src/bootstrap/auth/accountDirectory.ts';
import { createTestFixtures } from '../../../src/bootstrap/testing/fixtures';
import { verifyPassword } from '../../../src/core/auth/password.ts';
import type { ExecutionEnvelope } from '../../../src/core/contracts/application.ts';
import { createMfaSecretCodec } from '../../../src/core/crypto/mfaSecret';
import { defineModel, field } from '../../../src/core/database/model.ts';
import { postgresDialect } from '../../../src/core/database/sqlDialects.ts';
import { verifyTotp } from '../../../src/core/security/totp';
import { currentTenant } from '../../../src/core/tenant/tenantContext';
import { encryptionKeyring } from '../../helpers/encryptionKeyring.ts';

class User extends defineModel({
	table: 'users',
	fields: {
		id: field.number(),
		name: field.string(),
		email: field.string(),
		email_lookup: field.string(),
		password: field.string(),
		is_admin: field.boolean(),
		is_active: field.boolean(),
		auth_version: field.number(),
		tenant_id: field.number(),
		mfa_secret: field.nullable(field.string()),
		mfa_enabled: field.boolean(),
		mfa_recovery_codes: field.nullable(field.string()),
		mfa_last_totp_step: field.nullable(field.string()),
		session_valid_after: field.nullable(field.timestamp()),
		email_verified_at: field.nullable(field.timestamp()),
	},
}) {}

class AuthOneTimeToken extends defineModel({
	table: 'auth_one_time_tokens',
	fields: {
		id: field.number(),
		purpose: field.string(),
		user_id: field.number(),
		token_hash: field.string(),
		expires_at: field.timestamp(),
		consumed_at: field.nullable(field.timestamp()),
	},
}) {}

function directory(options: {
	rls: boolean;
	emailLookup?: boolean;
	mfa?: boolean;
	passkeys?: boolean;
	tenantColumn?: boolean;
}) {
	return defineAccountDirectory({ model: User, oneTimeTokenModel: AuthOneTimeToken, ...options });
}

interface Statement {
	readonly text: string;
	readonly params: readonly unknown[];
}

/**
 * A command boot whose transaction answers each statement from `rows`: the first pattern the
 * statement contains decides the rows it returns. Records the statements, the authority used and
 * whether the boot was disposed.
 */
function fakeBoot(
	rows: Readonly<Record<string, readonly unknown[]>>,
	options: { operations?: boolean } = {},
) {
	const statements: Statement[] = [];

	const authorities: { authority: string; envelope: ExecutionEnvelope }[] = [];

	const booted: unknown[] = [];

	let disposed = 0;

	const session = {
		dialect: postgresDialect,
		execute: async (statement: Statement) => {
			statements.push(statement);

			return (
				Object.entries(rows).find(([pattern]) => statement.text.includes(pattern))?.[1] ??
				(statement.text.startsWith('INSERT INTO initial_admin_provisioning') ? [{ id: 1 }] : [])
			);
		},
	};

	const authority =
		(name: string): AccountCommandApp['invoke'] =>
		async (envelope, work) => {
			authorities.push({ authority: name, envelope });

			return work({
				policy: {
					run: (
						_selected: unknown,
						scope: { kind: string; tenantId: number },
						run: (db: typeof session) => unknown,
					) => {
						expect(scope.kind).toBe('tenant');
						expect(envelope.tenant?.id).toBe(scope.tenantId);

						return run(session);
					},
				},
				database: {
					transaction: async (provision: (db: typeof session) => unknown) => provision(session),
				},
			} as never);
		};

	const boot = async (): Promise<AccountCommandApp> => {
		booted.push(true);

		return {
			invoke: authority('runtime'),
			...(options.operations === false ? {} : { operations: authority('operations') }),
			context: {
				dispose: async () => {
					disposed++;
				},
			},
		};
	};

	return {
		boot,
		statements,
		authorities,
		booted,
		disposed: () => disposed,
	};
}

test('MFA recovery uses the operations role and discards the old credential epoch', async () => {
	const fixture = fakeBoot({ 'FOR UPDATE': [{ id: 8 }] });

	await resetAccountMfa(
		{
			accounts: directory({ rls: true, emailLookup: true, mfa: true }),
			environment: { APP_ENV: 'local', FEATURE_FIELD_ENCRYPTION: 'false' },
			boot: fixture.boot,
		},
		' Recover@Example.Test ',
	);

	expect(fixture.authorities.map(({ authority }) => authority)).toEqual(['operations']);
	expect(fixture.statements[0]?.params).toEqual(['recover@example.test']);
	expect(fixture.statements[1]?.text).toContain('mfa_enabled = FALSE');
	expect(fixture.statements[2]?.text).toContain('auth_version = auth_version + 1');
	expect(fixture.disposed()).toBe(1);
});

const admin = { email: ' Admin@Example.TEST ', name: 'Admin', password: 'Provision!Password123' };

const plaintext = { APP_ENV: 'local', FEATURE_FIELD_ENCRYPTION: 'false' };

describe('initial admin provisioning', () => {
	test.each([{ APP_ENV: 'staging' }, { APP_ENV: 'local', NODE_ENV: 'production' }])(
		'refuses local enrollment in %j before opening resources',
		async (environment) => {
			const fake = fakeBoot({});

			await expect(
				provisionInitialAdmin(
					{ accounts: directory({ rls: true, mfa: true }), environment, boot: fake.boot },
					{ ...admin, tenantId: 1, localMfa: true },
				),
			).rejects.toThrow('only in a local or test environment');
			expect(fake.booted).toHaveLength(0);
		},
	);

	test('without tenancy it claims, checks and inserts through the runtime authority', async () => {
		const fake = fakeBoot({});

		await provisionInitialAdmin(
			{ accounts: directory({ rls: false }), environment: plaintext, boot: fake.boot },
			admin,
		);

		expect(fake.booted).toEqual([true]);
		expect(fake.authorities).toEqual([
			{
				authority: 'runtime',
				envelope: { kind: 'command', actor: { kind: 'system', policy: 'cli.initial-admin' } },
			},
		]);
		expect(fake.statements.map(({ text }) => text)).toEqual([
			'INSERT INTO initial_admin_provisioning (id, email) VALUES (1, $1) ON CONFLICT (id) DO NOTHING RETURNING id',
			'SELECT id FROM users WHERE is_admin = TRUE LIMIT 1',
			'SELECT id FROM users WHERE email = $1',
			'INSERT INTO users (name, email, password, is_admin) VALUES ($1, $2, $3, $4) RETURNING id',
		]);
		const insert = fake.statements.at(-1)?.params ?? [];

		expect(insert[0]).toBe('Admin');
		expect(insert[1]).toBe('admin@example.test');
		expect(insert[3]).toBe(true);
		expect(await verifyPassword(admin.password, String(insert[2]))).toBe(true);
		expect(fake.statements[2]?.params).toEqual(['admin@example.test']);
		expect(fake.disposed()).toBe(1);
	});

	test('a tenant column without tenancy places the admin in the home tenant', async () => {
		const fake = fakeBoot({});

		await provisionInitialAdmin(
			{
				accounts: directory({ rls: false, tenantColumn: true }),
				environment: plaintext,
				boot: fake.boot,
			},
			{ ...admin, tenantId: 9 },
		);

		expect(fake.statements.at(-1)?.text).toBe(
			'INSERT INTO users (name, email, password, is_admin, tenant_id) VALUES ($1, $2, $3, $4, $5) RETURNING id',
		);
		expect(fake.statements.at(-1)?.params.at(-1)).toBe(1);
	});

	test('with tenancy it writes through operations into the named tenant and makes the admin its owner', async () => {
		const fake = fakeBoot({
			'FROM tenant': [{ id: 4 }],
			'INSERT INTO users (': [{ id: 1 }],
			'INSERT INTO workspace_memberships': [{ user_id: 1 }],
		});

		const environment = { APP_ENV: 'local', KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

		await provisionInitialAdmin(
			{ accounts: directory({ rls: true, emailLookup: true }), environment, boot: fake.boot },
			{ ...admin, tenantId: 4 },
		);

		expect(fake.authorities.map(({ authority }) => authority)).toEqual(['operations']);
		const texts = fake.statements.map(({ text }) => text);

		expect(texts[2]).toBe('SELECT id FROM users WHERE email_lookup = $1');
		expect(texts[3]).toBe('SELECT id FROM tenant WHERE id = $1');
		expect(texts[4]).toBe(
			'INSERT INTO users (name, email, email_lookup, password, is_admin, tenant_id) VALUES ($1, $2, $3, $4, $5, $6) RETURNING id',
		);
		expect(texts[5]).toContain(
			'INSERT INTO workspace_memberships (tenant_id, user_id, role, status)',
		);
		const [, email, lookup] = fake.statements[4]?.params ?? [];

		// Field encryption is on by default with a keyring: the stored email is ciphertext.
		expect(email).not.toBe('admin@example.test');
		expect(fake.statements[2]?.params).toEqual([lookup]);
		expect(fake.statements[5]?.params).toEqual([4, 1]);
	});

	for (const [refusal, rows, rls] of [
		[
			'The one-time initial admin has already been provisioned.',
			{ 'INSERT INTO initial_admin_provisioning': [] },
			false,
		],
		['An admin already exists.', { 'is_admin = TRUE': [{ id: 1 }] }, false],
		[
			'The account already exists; provisioning never promotes accounts.',
			{ 'WHERE email = $1': [{ id: 2 }] },
			false,
		],
		['The workspace does not exist.', {}, true],
		['Initial workspace membership is missing.', { 'FROM tenant': [{ id: 1 }] }, true],
	] as const) {
		test(`refuses inside the transaction: ${refusal}`, async () => {
			const fake = fakeBoot(rows);

			await expect(
				provisionInitialAdmin(
					{ accounts: directory({ rls }), environment: plaintext, boot: fake.boot },
					{ ...admin, tenantId: 1 },
				),
			).rejects.toThrow(refusal);
			expect(fake.disposed()).toBe(1);
		});
	}

	test('with tenancy and no operations authority it refuses before any statement', async () => {
		const fake = fakeBoot({}, { operations: false });

		await expect(
			provisionInitialAdmin(
				{ accounts: directory({ rls: true }), environment: plaintext, boot: fake.boot },
				{ ...admin, tenantId: 1 },
			),
		).rejects.toThrow(
			'RLS initial-admin provisioning requires OPERATIONS_DATABASE_URL with a separately validated operations role.',
		);
		expect(fake.statements).toEqual([]);
		expect(fake.disposed()).toBe(1);
	});
});

describe('account encryption rotation', () => {
	const keyed = { APP_ENV: 'local', KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

	test('needs a keyring before booting', async () => {
		const fake = fakeBoot({});

		await expect(
			rotateAccountEncryption({
				accounts: directory({ rls: false, emailLookup: true, mfa: true }),
				environment: { APP_ENV: 'local' },
				boot: fake.boot,
			}),
		).rejects.toThrow('encryption:rotate needs KMS_ENCRYPTION_KEYRING.');
		expect(fake.booted).toEqual([]);
	});

	test('has nothing to rotate when no account field is encrypted', async () => {
		for (const [accounts, environment] of [
			[directory({ rls: false }), keyed],
			[
				directory({ rls: false, emailLookup: true }),
				{ ...keyed, FEATURE_FIELD_ENCRYPTION: 'false' },
			],
		] as const) {
			const fake = fakeBoot({});

			expect(
				await rotateAccountEncryption({ accounts, environment, boot: fake.boot }),
			).toBeUndefined();
			expect(fake.booted).toEqual([]);
		}
	});

	test('with tenancy and no operations authority it refuses and disposes the boot', async () => {
		const fake = fakeBoot({}, { operations: false });

		await expect(
			rotateAccountEncryption({
				accounts: directory({ rls: true, mfa: true }),
				environment: keyed,
				boot: fake.boot,
			}),
		).rejects.toThrow('RLS encryption rotation requires OPERATIONS_DATABASE_URL');
		expect(fake.booted).toHaveLength(1);
		expect(fake.disposed()).toBe(1);
	});

	test('a failed account batch reports fresh-run recovery and preserves the underlying error', async () => {
		const fake = fakeBoot({});

		await expect(
			rotateAccountEncryption({
				accounts: directory({ rls: false, mfa: true }),
				environment: keyed,
				boot: fake.boot,
			}),
		).rejects.toMatchObject({
			message: expect.stringContaining('rerun bun strata encryption:rotate to start a fresh pass'),
			cause: expect.objectContaining({
				message: 'Encryption rotation batch failed; resume using its persisted checkpoint.',
			}),
		});
		expect(fake.disposed()).toBe(1);
	});
});

describe('workspace commands and application fixtures', () => {
	const environment = { ...plaintext, KMS_ENCRYPTION_KEYRING: encryptionKeyring() };

	const workspace = { id: 7, slug: 'north-east' };

	const records = {
		'INSERT INTO tenant': [workspace],
		'INSERT INTO users': [{ id: 20 }],
		'INSERT INTO workspace_memberships': [{ user_id: 20 }],
	};

	function scoped(rows: Record<string, readonly unknown[]> = records, rls = true) {
		const fake = fakeBoot(rows);

		return {
			fake,
			setup: async () =>
				createTestFixtures({
					...(await fake.boot()),
					environment,
					accounts: directory({ rls, mfa: true, tenantColumn: rls }),
					resolveTenant: async () => workspace,
					outbox: { processNext: async () => false },
				}),
		};
	}

	test('workspace command and fixture creation share slug checks and operations ownership', async () => {
		const { fake, setup } = scoped();

		const command = { boot: fake.boot, accounts: directory({ rls: true }), environment };

		expect(await createWorkspace(command, 'north-east')).toEqual(workspace);
		expect(fake.disposed()).toBe(1);
		expect(fake.statements[0]?.params).toEqual(['north-east']);
		const fixtures = await setup();

		for (const invalid of ['', 'a--b', 'A', 'a'.repeat(64)]) {
			await expect(fixtures.workspaces.create(invalid)).rejects.toThrow('Workspace slug');
		}

		expect(fake.statements).toHaveLength(1);
		expect(await fixtures.workspaces.create()).toEqual(workspace);
		expect(fake.statements[1]?.params[0]).toMatch(/^test-[a-f0-9-]{36}$/);
		expect(fake.authorities.every((entry) => entry.authority === 'operations')).toBe(true);
		const duplicate = fakeBoot({});

		await expect(
			createWorkspace({ ...command, boot: duplicate.boot }, 'north-east'),
		).rejects.toThrow('already exists');
		expect(duplicate.disposed()).toBe(1);
	});
	test('workspace test reads use the runtime and cannot silently fall back to another workspace', async () => {
		const { fake, setup } = scoped();

		const fixtures = await setup();

		await expect(fixtures.workspaces.run(0, () => true)).rejects.toThrow('positive workspace');
		await expect(fixtures.workspaces.run(9, () => true)).rejects.toThrow('unavailable');
		expect(
			await fixtures.workspaces.run(7, (_db, selected) => {
				expect(currentTenant()).toEqual(workspace);
				expect(Object.isFrozen(selected)).toBe(true);

				return selected.id;
			}),
		).toBe(7);
		expect(currentTenant()).toBeNull();
		expect(fake.authorities.map((x) => x.authority)).toEqual([
			'operations',
			'operations',
			'runtime',
		]);
	});
	test('privileged fixtures require verified accounts and a usable protected second factor', async () => {
		const { fake, setup } = scoped();

		const fixtures = await setup();

		await expect(fixtures.users.create({ role: 'owner', verified: false })).rejects.toThrow(
			'verification and MFA',
		);
		await expect(fixtures.users.create({ role: 'admin', mfa: false })).rejects.toThrow(
			'verification and MFA',
		);
		await expect(fixtures.users.create({ role: 'root' as never })).rejects.toThrow(
			'Invalid account fixture role',
		);
		const disabled = createTestFixtures({
			...(await fake.boot()),
			environment: { ...environment, FEATURE_MFA: 'false' },
			accounts: directory({ rls: false, mfa: true }),
			resolveTenant: async () => null,
			outbox: { processNext: async () => false },
		});

		await expect(disabled.users.create({ mfa: true })).rejects.toThrow('enabled application MFA');
		await expect(disabled.users.create({ workspaceId: 1 })).rejects.toThrow(
			'only in an RLS application',
		);
		expect(fake.statements).toHaveLength(0);
		const user = await fixtures.users.create({ role: 'owner', workspaceId: 7 });

		expect(user.id).toBe(20);
		const values = fake.statements[0]?.params;

		assert.ok(values);

		expect(await verifyPassword(user.password, String(values[2]))).toBe(true);
		expect(values.slice(3, 7)).toEqual([true, expect.anything(), 7, true]);
		const protectedSecret = String(values[7]);

		const secret = createMfaSecretCodec(environment).revealMfaSecret(protectedSecret);

		expect(secret).not.toBe(protectedSecret);
		const code = user.code();

		assert.ok(secret);
		assert.ok(code);
		expect(verifyTotp(secret, code)).toBe(true);
		expect(fake.statements[1]?.params).toEqual(['owner', 7, 20]);
	});
	test('ordinary fixtures avoid privileged defaults and refuse missing writes', async () => {
		const { fake, setup } = scoped(records, false);

		const user = await (await setup()).users.create();

		expect(user.code()).toBeUndefined();
		expect(fake.statements[0]?.params.slice(3)).toEqual([false, null]);
		expect(fake.authorities.map((x) => x.authority)).toEqual(['runtime']);
		await expect((await scoped({}, false).setup()).users.create()).rejects.toThrow(
			'returned no row',
		);
		await expect(
			(await scoped({ 'INSERT INTO users': [{ id: 20 }] }).setup()).users.create({
				workspaceId: 7,
			}),
		).rejects.toThrow('membership is missing');
	});
	test('fixture accounts are deleted on the connection that created them', async () => {
		for (const [rls, authority] of [
			[true, 'operations'],
			[false, 'runtime'],
		] as const) {
			const { fake, setup } = scoped({}, rls);

			await (await setup()).users.delete(20);

			expect(fake.statements.map(({ text, params }) => ({ text, params }))).toEqual([
				{ text: 'DELETE FROM users WHERE id = $1', params: [20] },
			]);
			expect(fake.authorities.map((entry) => entry.authority)).toEqual([authority]);
		}

		const bare = createTestFixtures({
			...(await fakeBoot({}).boot()),
			environment,
			resolveTenant: async () => null,
			outbox: { processNext: async () => false },
		});

		await expect(bare.users.delete(20)).rejects.toThrow('defineApp.auth.accounts');
	});
	test('local administrator enrollment returns the same factor stored under encryption', async () => {
		const fake = fakeBoot({});

		const config = { environment, boot: fake.boot, accounts: directory({ rls: false, mfa: true }) };

		await expect(
			provisionInitialAdmin(
				{ ...config, environment: { ...environment, FEATURE_MFA: 'false' } },
				{ ...admin, localMfa: true },
			),
		).rejects.toThrow('active application MFA');
		async function* passwordInput() {
			yield new TextEncoder().encode(admin.password);
		}

		await expect(
			runInitialAdminCommand(
				['--email', admin.email, '--name', admin.name, '--password-stdin', '--local-mfa'],
				{
					tenantRequired: false,
					input: passwordInput(),
					provision: (input) =>
						provisionInitialAdmin(
							{ ...config, environment: { ...environment, FEATURE_MFA: 'false' } },
							input,
						),
				},
			),
		).rejects.toThrow('Pre-enrollment requires active application MFA.');
		expect(fake.booted).toHaveLength(0);
		const result = await provisionInitialAdmin(config, { ...admin, localMfa: true });

		assert.ok(result);
		const key = new URL(result.otpauth).searchParams.get('secret');

		const values = fake.statements.at(-1)?.params;

		assert.ok(values);

		expect(values.at(-1)).toBeInstanceOf(Date);
		expect(key).toBeTruthy();
		expect(values.at(-2)).not.toBe(key);
		expect(createMfaSecretCodec(environment).revealMfaSecret(String(values.at(-2)))).toBe(key);
	});
	test('MFA reset revokes passkey challenges and credentials only for the locked account', async () => {
		const fake = fakeBoot({ 'FOR UPDATE': [{ id: 19 }] });

		const config = {
			environment,
			boot: fake.boot,
			accounts: directory({ rls: false, mfa: true, passkeys: true }),
		};

		await expect(
			resetAccountMfa({ ...config, accounts: directory({ rls: false, mfa: false }) }, admin.email),
		).rejects.toThrow('no MFA enrollment');
		expect(fake.booted).toHaveLength(0);
		await resetAccountMfa(config, admin.email);
		expect(fake.statements.filter((s) => s.text.startsWith('DELETE FROM auth_passkey'))).toEqual(
			['auth_passkey_challenges', 'auth_passkeys'].map((table) => ({
				text: `DELETE FROM ${table} WHERE user_id = $1`,
				params: [19],
			})),
		);
		const missing = fakeBoot({});

		await expect(resetAccountMfa({ ...config, boot: missing.boot }, admin.email)).rejects.toThrow(
			'Active account not found',
		);
		expect(missing.statements).toHaveLength(1);
		expect(missing.disposed()).toBe(1);
	});
});
