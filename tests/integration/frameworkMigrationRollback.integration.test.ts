import { expect, test } from 'bun:test';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';

import { createPersistenceInvocation } from '@getstrata/bootstrap/persistenceInvocation';
import { createFieldEncryptionRotationMigration } from '@getstrata/core/crypto/fieldEncryptionRotation';
import { createDatabaseBindings } from '@getstrata/core/database/bindings';
import { Schema } from '@getstrata/core/database/schema';
import { DATABASE_SESSION_TOKEN } from '@getstrata/core/database/tokens';
import { createSqlOutboxBindings } from '@getstrata/core/events/outbox';
import { createApplication } from '@getstrata/core/runtime/application';
/** Framework migrations roll back while their tables are empty and refuse once they hold rows. */
import { SQL } from 'bun';

import {
	createAccountSchemaMigration,
	createScimSchemaMigration,
} from '../../src/bootstrap/auth/accountSchema';
import { createMigrationCommands } from '../../src/bootstrap/migrationCommands';
import { createFrameworkSchemaMigration } from '../../src/core/database/migrations/frameworkSchema';
import { whileTablesEmptySql } from '../../src/core/database/migrations/rollbackGuard';
import type { Migration } from '../../src/core/database/migrations/types';
import { postgresUrlOptions } from '../../src/core/database/postgresNative';
import { createOutboxMigration } from '../../src/core/events/outbox/migration';
import { createJobFlowMigration } from '../../src/core/queue/jobFlows';
import { withIsolatedPostgres } from '../helpers/isolatedPostgres';
import { withMigrationPostgres } from '../helpers/migrationPostgres';

function required<T>(value: T | undefined): T {
	if (value === undefined) {
		throw new Error('Expected a value.');
	}

	return value;
}

const USER = `INSERT INTO users (id, name, email, email_lookup, password)
	VALUES (1, 'a', 'a@example.test', 'a@example.test', 'x')`;

function withConnection(work: (sql: SQL) => Promise<void>) {
	return withIsolatedPostgres(async (database) => {
		const sql = new SQL({ ...postgresUrlOptions(database.url), max: 1 });

		try {
			await work(sql);
		} finally {
			await sql.close();
		}
	});
}

async function tables(sql: SQL): Promise<string[]> {
	const rows = await sql.unsafe(
		"SELECT tablename FROM pg_tables WHERE schemaname = 'public' ORDER BY tablename",
	);

	return rows.map((row: { tablename: string }) => row.tablename);
}

async function up(sql: SQL, migrations: readonly Migration[]): Promise<void> {
	for (const migration of migrations) {
		await migration.up(sql);
	}
}

async function down(sql: SQL, migrations: readonly Migration[]): Promise<void> {
	for (const migration of [...migrations].reverse()) {
		await migration.down(sql);
	}
}

for (const [tenancy, options] of [
	['no tenancy', {}],
	['SCIM without tenancy', { scim: true }],
	['row-level security', { rls: true }],
] as const) {
	const rls = 'rls' in options;

	const framework = createFrameworkSchemaMigration('0001', { rls });

	const accounts = createAccountSchemaMigration('0002', options);

	const rotation = createFieldEncryptionRotationMigration('0003', { rls });

	test(`empty framework tables roll back with ${tenancy}`, () =>
		withConnection(async (sql) => {
			await up(sql, [framework, accounts, rotation]);
			await down(sql, [framework, accounts, rotation]);

			expect(await tables(sql)).toEqual([]);
		}));

	test(`rows stop the rollback that would delete them with ${tenancy}`, () =>
		withConnection(async (sql) => {
			await up(sql, [framework, accounts, rotation]);
			const before = await tables(sql);

			if (rls) {
				await sql.unsafe("INSERT INTO tenant (id, slug) VALUES (7, 'acme')");
				await expect(accounts.down(sql)).rejects.toThrow(
					'Cannot roll back the account schema while it holds users, workspaces or a provisioning claim.',
				);
			} else {
				await sql.unsafe(USER);
				await expect(accounts.down(sql)).rejects.toThrow(
					'Cannot roll back the account schema while it holds users or a provisioning claim.',
				);
			}

			await sql.unsafe(
				`INSERT INTO strata_encryption_rotation
					(run_id, definition_hash, probe, lookup_probe, claim_token)
					VALUES ('r', 'h', 'p', 'l', 't')`,
			);
			await expect(rotation.down(sql)).rejects.toThrow('while it contains data');
			expect(await tables(sql)).toEqual(before);
		}));
}

test('users hidden by row security still stop the rollback', () =>
	withConnection(async (sql) => {
		const accounts = createAccountSchemaMigration('0002', { rls: true });

		const role = `rollback_probe_${crypto.randomUUID().replaceAll('-', '')}`;

		await accounts.up(sql);
		await sql.unsafe(`CREATE ROLE ${role}`);

		try {
			await sql.unsafe(`ALTER TABLE users OWNER TO ${role}`);
			await sql.unsafe(`ALTER TABLE tenant OWNER TO ${role}`);
			await sql.unsafe(`ALTER TABLE initial_admin_provisioning OWNER TO ${role}`);
			await sql.unsafe(`SET ROLE ${role}`);
			await expect(accounts.down(sql)).rejects.toThrow('row-level security');
		} finally {
			await sql.unsafe('RESET ROLE');
			await sql.unsafe(`REASSIGN OWNED BY ${role} TO CURRENT_USER`);
			await sql.unsafe(`DROP OWNED BY ${role}`);
			await sql.unsafe(`DROP ROLE ${role}`);
		}
	}));

test('SCIM added to an account schema rolls back until it holds a profile', () =>
	withConnection(async (sql) => {
		const accounts = createAccountSchemaMigration('0002');

		const scim = createScimSchemaMigration('0008');

		await up(sql, [accounts, scim]);
		await sql.unsafe(USER);
		await scim.down(sql);
		await scim.up(sql);
		await sql.unsafe(
			`INSERT INTO auth_scim_profiles (id, tenant_id, user_id, user_name, user_name_key, name)
				VALUES (gen_random_uuid(), 1, 1, 'a', 'a', '{}')`,
		);

		await expect(scim.down(sql)).rejects.toThrow(
			'Cannot roll back the SCIM schema while it holds provisioned profiles.',
		);
		await sql.unsafe('DELETE FROM auth_scim_profiles');
		await scim.down(sql);
		expect(await tables(sql)).not.toContain('tenant');
	}));

const source = resolve(import.meta.dir, '../../src');

for (const tenancy of ['none', 'rls'] as const) {
	test(`a freshly migrated application with tenancy ${tenancy} migrates, rolls back and migrates again`, () =>
		withMigrationPostgres(async (database) => {
			const directory = await mkdtemp(join(tmpdir(), 'strata-rollback-'));

			const rls = tenancy === 'rls';

			const migrations = [
				[
					'0001_framework',
					'createFrameworkSchemaMigration',
					'core/database/migrations/frameworkSchema',
				],
				['0002_accounts', 'createAccountSchemaMigration', 'bootstrap/auth/accountSchema'],
				[
					'0003_rotation',
					'createFieldEncryptionRotationMigration',
					'core/crypto/fieldEncryptionRotation',
				],
			] as const;

			try {
				for (const [name, factory, module] of migrations) {
					await writeFile(
						join(directory, `${name}.ts`),
						`import { ${factory} } from '${source}/${module}';\nexport default ${factory}('${name}', { rls: ${rls} });\n`,
					);
				}

				const environment = {
					APP_ENV: 'test',
					DATABASE_URL: database.runtimeUrl,
					MIGRATION_DATABASE_URL: database.url,
				};

				const commands = createMigrationCommands({
					directory,
					tenancy,
					initializeLocalWorkspace: rls,
					database: () => ({ url: database.runtimeUrl }),
					runtimeGrants: {},
				});

				const report = { log() {} };

				expect(await commands.migrate(environment, report)).toBe(3);
				expect(await commands.rollback(environment, report)).toBe(3);
				expect(await commands.migrate(environment, report)).toBe(3);
			} finally {
				await rm(directory, { recursive: true, force: true });
			}
		}, 'rollback'));
}

test('a provisioning claim stops the account schema rollback', () =>
	withConnection(async (sql) => {
		const accounts = createAccountSchemaMigration('0002');

		await accounts.up(sql);
		await sql.unsafe("INSERT INTO initial_admin_provisioning (id, email) VALUES (1, 'r@x.test')");

		await expect(accounts.down(sql)).rejects.toThrow('a provisioning claim');
		expect(await tables(sql)).toContain('initial_admin_provisioning');
	}));

test('an undelivered event hidden by forced row security stops the outbox rollback', () =>
	withConnection(async (sql) => {
		const outbox = createOutboxMigration('0001', { rls: true });

		const role = `rollback_probe_${crypto.randomUUID().replaceAll('-', '')}`;

		await sql.unsafe(`CREATE ROLE ${role}`);

		try {
			await sql.unsafe(`GRANT ALL ON SCHEMA public TO ${role}`);
			await sql.unsafe(`SET ROLE ${role}`);
			await outbox.up(sql);
			await sql.unsafe('RESET ROLE');
			await sql.unsafe("INSERT INTO strata_outbox_event VALUES ('e','n',1,7,'{}',0,'t',null)");
			await sql.unsafe(
				"INSERT INTO strata_outbox_delivery (event_id, listener_name, status, max_attempts, available_at) VALUES ('e','l','pending',3,0)",
			);
			await sql.unsafe(`SET ROLE ${role}`);

			await expect(outbox.down(sql)).rejects.toThrow('row-level security');
		} finally {
			await sql.unsafe('RESET ROLE');
			await sql.unsafe(`DROP OWNED BY ${role}`);
			await sql.unsafe(`DROP ROLE ${role}`);
		}
	}));

const GUARD = whileTablesEmptySql({
	tables: ['guarded'],
	message: 'Held.',
	statements: ['DROP TABLE guarded'],
});

const flows = createJobFlowMigration('flows');

for (const { name, prepare, insert, down, refusal } of [
	{
		name: 'the shared guard',
		prepare: async (sql: SQL) => {
			await sql.unsafe('CREATE TABLE guarded (id INTEGER)');
		},
		insert: 'INSERT INTO guarded VALUES (1)',
		down: async (sql: SQL) => {
			await sql.unsafe(GUARD);
		},
		refusal: 'Held.',
	},
	{
		name: 'the job flow schema',
		prepare: (sql: SQL) => flows.up(sql),
		insert: `INSERT INTO strata_job_flow (id, kind, total, plan)
			VALUES (gen_random_uuid(), 'chain', 1, '[]')`,
		down: (sql: SQL) => flows.down(sql),
		refusal: 'outstanding work remains',
	},
]) {
	test(`a row another transaction has not committed yet still stops ${name}`, () =>
		withIsolatedPostgres(async (database) => {
			const options = { ...postgresUrlOptions(database.url), max: 1 };

			const writer = new SQL(options);

			const rollback = new SQL(options);

			try {
				await prepare(writer);
				const held = await writer.reserve();

				await held.unsafe('BEGIN');
				await held.unsafe(insert);
				const outcome = down(rollback).then(
					() => 'dropped',
					(error: unknown) => String(error),
				);

				const observer = new SQL(options);

				const deadline = Date.now() + 5_000;

				const waiting = async () =>
					(
						await observer.unsafe(
							"SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event_type = 'Lock'",
						)
					).length;

				while (!(await waiting()) && Date.now() < deadline) {
					await Bun.sleep(5);
				}

				await observer.close();
				await held.unsafe('COMMIT');
				held.release();

				expect(await outcome).toContain(refusal);
			} finally {
				await writer.close();
				await rollback.close();
			}
		}));
}

test('the guard leaves row security as it found it for the rest of its transaction', () =>
	withConnection(async (sql) => {
		await sql.unsafe('CREATE TABLE guarded (id INTEGER)');
		await sql.begin(async (transaction) => {
			await transaction.unsafe(GUARD);
			const [setting] = await transaction.unsafe("SELECT current_setting('row_security') AS value");

			expect(setting.value).toBe('on');
		});
	}));

test('dropIfEmpty quotes mixed-case and reserved table names', () =>
	withConnection(async (sql) => {
		for (const table of ['order', 'MixedCase']) {
			await sql.unsafe(`CREATE TABLE "${table}" (id INTEGER)`);
			await sql.unsafe(`INSERT INTO "${table}" VALUES (1)`);
			const drop = () => Schema.run(sql, (schema) => void schema.dropIfEmpty(table));

			await expect(drop()).rejects.toThrow(`Cannot roll back ${table} while it contains data.`);
			await sql.unsafe(`DELETE FROM "${table}"`);
			await drop();
		}

		expect(await tables(sql)).toEqual([]);
	}));

for (const [schema, migration] of [
	['outbox', createOutboxMigration('0001')],
	['framework', createFrameworkSchemaMigration('0001')],
] as const) {
	test(`a publication under way does not deadlock with the ${schema} rollback`, () =>
		withIsolatedPostgres(async (database) => {
			const options = { ...postgresUrlOptions(database.url), max: 1 };

			const migrator = new SQL(options);

			const blocker = new SQL(options);

			const observer = new SQL(options);

			let app: ReturnType<typeof createApplication> | undefined;

			const bindings = createSqlOutboxBindings({
				connection: 'main',
				tenancy: 'none',
				listeners: [{ name: 'probe', event: 'published', async handle() {} }],
				invoke: (input, work) => createPersistenceInvocation(required(app), 'main')(input, work),
			});

			const waiting = async (type: string) => {
				const deadline = Date.now() + 5_000;

				while (Date.now() < deadline) {
					const rows = await observer.unsafe(
						'SELECT 1 FROM pg_stat_activity WHERE datname = current_database() AND wait_event = $1',
						[type],
					);

					if (rows.length) {
						return;
					}

					await Bun.sleep(5);
				}

				throw new Error(`Nothing waited on a ${type} lock.`);
			};

			try {
				await migration.up(migrator);
				// Pauses the publisher between the event it has written and its delivery.
				await migrator.unsafe(
					"CREATE FUNCTION hold() RETURNS trigger LANGUAGE plpgsql AS 'BEGIN PERFORM pg_advisory_xact_lock(7); RETURN NULL; END'",
				);
				await migrator.unsafe(
					'CREATE TRIGGER hold AFTER INSERT ON strata_outbox_event FOR EACH ROW EXECUTE FUNCTION hold()',
				);
				app = createApplication({
					providers: [],
					services: [
						...bindings.services,
						...createDatabaseBindings({
							default: 'main',
							connections: { main: { url: database.url, max: 2 } },
							preparation: [bindings.token],
						}),
					],
				});
				await app.start();
				const held = await blocker.reserve();

				await held.unsafe('SELECT pg_advisory_lock(7)');
				const publishing = app.run((scope) => {
					const outbox = scope.resolve(bindings.token);

					return scope
						.resolve(DATABASE_SESSION_TOKEN)
						.transaction((tx) => outbox.publish(tx, 'published', {}));
				});

				void publishing.catch(() => {});
				await waiting('advisory');
				const rollback = migration.down(migrator).then(
					() => 'dropped',
					(error: unknown) => String(error),
				);

				await waiting('relation');
				await held.unsafe('SELECT pg_advisory_unlock(7)');
				held.release();

				await publishing;
				expect(await rollback).toContain('undelivered events');
			} finally {
				await app?.stop();
				await Promise.all([migrator.close(), blocker.close(), observer.close()]);
			}
		}));
}
